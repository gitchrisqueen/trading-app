/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Edge and boundary tests for src/engine/zones.js, written to kill surviving mutants (task E06f-b, issue #263).
// Every case pins a behaviour the module's comments or the spec (wiki/TradingStrategyDoc_text_only.md sections 4,
// 4.3, 5.1 and 12) state: the legacy base reading, the leg counts at the edges of a series, "more than" in the
// invalidation depth, the zone registry that bounded bar maps rely on (issue #134), and the zone selections.
// Rows are bar(index, open, high, low, close). Boring: body <= 0.5 x range. Exciting: body > 0.5 x range.
// The bounded-update oracle keeps no TradingLogic: engine.boundedbars covers the full engine, but it is too slow
// to be in the mutation test set (docs/eval-mutation.md).

const zones = require('../src/engine/zones');
const {createParams} = require('../src/engine/params');
const f = require('./fixtures/candles');

const P = createParams();
const find = (bars, overrides) => zones.findSpecZones(bars, createParams(overrides));
const only = (map) => {
    expect(map.size).toBe(1);
    return [...map.values()][0];
};
const idx = (time) => (time - f.T0) / f.MINUTE;
const boring = (i) => f.bar(i, 100, 103, 97, 100.5);

describe('legacy zone properties (backtest comparison only)', () => {
    // Base bodies span 91 to 92
    const base = f.DBR_BASE;

    test.each([
        // price, proximal, distal, isSupply, isDemand
        [105, 92, 91, false, true],
        [91.2, 91, 92, false, true],
        [91.5, 92, 91, true, false],
        [91.8, 92, 91, true, false],
        [80, 91, 92, true, false],
        [92, 92, 91, false, false],
        [91, 91, 92, false, false]
    ])('price %p reads proximal %p, distal %p, supply %p, demand %p', (price, proximal, distal, supply, demand) => {
        expect(zones.legacyGetZoneProperties(base, price)).toEqual(
            {proximal: proximal, distal: distal, isSupply: supply, isDemand: demand});
    });

    test('a price exactly on the proximal line is neither supply nor demand, so classifyZones skips it', () => {
        const map = zones.classifyZones([base], 92, () => true);
        expect(map.supply.size + map.demand.size + map.freshsupply.size + map.freshdemand.size).toBe(0);
    });

    test('classifyZones puts a zone that is not fresh in supply or demand only', () => {
        const map = zones.classifyZones([base, f.RBD_BASE], 100, (zone) => zone === f.RBD_BASE);
        expect([...map.demand.keys()]).toEqual([base[0].time]);
        expect([...map.freshdemand.keys()]).toEqual([]);
        expect([...map.supply.keys()]).toEqual([f.RBD_BASE[0].time]);
        expect([...map.freshsupply.keys()]).toEqual([f.RBD_BASE[0].time]);
        const demandFresh = zones.classifyZones([base], 100, () => true);
        expect([...demandFresh.freshdemand.keys()]).toEqual([base[0].time]);
    });
});

describe('legacy base discovery (baseMinSize)', () => {
    const run = (pattern, size) => {
        // 'b' is a boring bar, 'x' an exciting one
        const bars = [...pattern].map((c, i) => c === 'b' ? boring(i) : f.bar(i, 100, 111, 99, 110));
        return zones.legacyDiscoverBasesFromBars(bars, size);
    };
    const starts = (map) => [...map.values()].map((base) => [idx(base[0].time), base.length]);

    test('a run of exactly baseMinSize boring bars is a base, a shorter one is not', () => {
        expect(starts(run('xbbx', 2))).toEqual([[1, 2]]);
        expect(starts(run('xbbx', 3))).toEqual([]);
    });

    test('an exciting bar ends a run: the next base starts empty', () => {
        expect(starts(run('bbxbbbx', 2))).toEqual([[0, 2], [3, 3]]);
    });

    test('the run that ends the series counts, at exactly baseMinSize', () => {
        expect(starts(run('xbb', 2))).toEqual([[1, 2]]);
        expect(starts(run('xbb', 3))).toEqual([]);
        expect(starts(run('xbbbb', 2))).toEqual([[1, 4]]);
    });

    test('an exciting bar after a run too short keeps no base', () => {
        expect(starts(run('bxbbx', 2))).toEqual([[2, 2]]);
    });
});

describe('spec detection parameter checks', () => {
    test('the messages name the bad value and the allowed ones', () => {
        expect(() => find(f.DBR, {distalSpan: 'base'}))
            .toThrow('Unknown distalSpan "base": use base_plus_first_legout or entire_structure');
        expect(() => find(f.DBR, {proximalMode: 'wick'}))
            .toThrow('Unknown proximalMode "wick": image1 defines only base_body');
        expect(() => find(f.DBR, {minLegInCandles: 0})).toThrow('minLegInCandles must be an integer of 1 or more');
        expect(() => find(f.DBR, {minLegOutCandles: 0.5})).toThrow('minLegOutCandles must be an integer of 1 or more');
        expect(() => find(f.DBR, {invalidateDepth: 1.01})).toThrow('invalidateDepth must be between 0 and 1');
        expect(() => find(f.DBR, {invalidateDepth: -0.01})).toThrow('invalidateDepth must be between 0 and 1');
    });

    test('invalidateDepth of exactly 0 and exactly 1 are allowed, and a leg minimum of exactly 1', () => {
        expect(find(f.DBR, {invalidateDepth: 0}).size).toBe(1);
        expect(find(f.DBR, {invalidateDepth: 1}).size).toBe(1);
        expect(find(f.DBR, {minLegInCandles: 1, minLegOutCandles: 1}).size).toBe(1);
    });
});

describe('spec detection at the edges of a series', () => {
    test('the leg-in is only the exciting run that touches the base, not boring bars before it', () => {
        const zone = only(find([boring(0), boring(1)].concat(f.DBR.map((b, i) => f.bar(i + 2, b.open, b.high, b.low,
            b.close)))));
        expect(idx(zone.legInStartTime)).toBe(2);
        expect(idx(zone.legOutEndTime)).toBe(7);
        expect(zone.map((b) => idx(b.time))).toEqual([4, 5]);
    });

    test('the leg-out is only the exciting run that touches the base, not boring bars after it', () => {
        const zone = only(find(f.DBR.concat([boring(6), boring(7)])));
        expect(idx(zone.legOutEndTime)).toBe(5);
    });

    test('a leg-in that is the first bar of the series counts', () => {
        const bars = [f.DBR[1], f.DBR[2], f.DBR[3], f.DBR[4]].map((b, i) =>
            f.bar(i, b.open, b.high, b.low, b.close));
        const zone = only(find(bars));
        expect(idx(zone.legInStartTime)).toBe(0);
        expect(find(bars, {minLegInCandles: 2}).size).toBe(0);
    });

    test('a leg-out that is the last bar of the series counts', () => {
        const zone = only(find(f.DBR.slice(0, 5)));
        expect(idx(zone.legOutEndTime)).toBe(4);
        expect(find(f.DBR.slice(0, 5), {minLegOutCandles: 2}).size).toBe(0);
    });

    test('a base that runs to the end of the series has no leg-out yet', () => {
        expect(find(f.DBR.slice(0, 4).concat([boring(4), boring(5)])).size).toBe(0);
        expect(find([boring(0), boring(1)]).size).toBe(0);
    });

    test('entire_structure takes the distal from the last leg-in candle to the first leg-out candle only', () => {
        // A far wick low at bar 0 (a leg-in candle before the last one) and one at bar 7 (after the first leg-out
        // candle) are outside the span: only the last leg-in candle (bar 1) and the first leg-out candle count
        const bars = [f.bar(0, 110, 111, 70, 75), f.DBR[1], f.DBR[2], f.DBR[3], f.DBR[4], f.bar(5, 61, 112, 60, 111)];
        expect(only(find(bars, {distalSpan: 'entire_structure'})).distal).toBe(88);
        expect(only(find(bars)).distal).toBe(88);
    });

    test('supply with entire_structure reaches the last leg-in wick high and no higher', () => {
        const rbd = f.RBD.slice();
        rbd[0] = f.bar(0, 90, 150, 89, 140); // an earlier leg-in candle: outside the span
        rbd[1] = f.bar(1, 100, 118, 99, 112); // the last leg-in candle
        rbd[5] = f.bar(5, 160, 160, 90, 91); // the second leg-out candle: outside the span
        expect(only(find(rbd, {distalSpan: 'entire_structure'})).distal).toBe(118);
        expect(only(find(rbd)).distal).toBe(113);
    });

    test('the pattern letters follow the direction of the last leg-in candle and the first leg-out candle', () => {
        // A mixed leg-in (drop then rally) and a mixed leg-out (drop then rally)
        const bars = [f.bar(0, 100, 101, 89, 90), f.bar(1, 90, 102, 89, 101), f.bar(2, 101, 103, 99, 101.5),
            f.bar(3, 101.5, 112, 101, 111), f.bar(4, 111, 112, 100, 101)];
        const zone = only(find(bars, {allowContinuation: true}));
        expect(zone.pattern).toBe('RBR');
        expect(zone.zoneType).toBe('demand');
    });

    test('allowContinuation does not change the type of a reversal, and a continuation still needs a leg-out', () => {
        expect(only(find(f.DBR, {allowContinuation: true})).pattern).toBe('DBR');
        expect(only(find(f.RBD, {allowContinuation: true})).pattern).toBe('RBD');
        expect(find(f.RBR.slice(0, 3), {allowContinuation: true}).size).toBe(0);
    });
});

describe('zoneInvalidation edges (spec section 5.1)', () => {
    const dbr = () => only(find(f.DBR)); // proximal 92, distal 88, height 4, first leg-out bar 4
    const next = (open, high, low, close) => f.DBR.concat([f.bar(6, open, high, low, close)]);

    test('a close exactly on the distal line is "deeper than invalidateDepth", not "beyond distal"', () => {
        expect(zones.zoneInvalidation(dbr(), next(90, 91, 87, 88), P).reason).toBe('close deeper than invalidateDepth');
    });

    test('with invalidateDepth 1 a close on the distal line keeps the zone, and one beyond it ends it', () => {
        const deepest = createParams({invalidateDepth: 1});
        expect(zones.zoneInvalidation(dbr(), next(90, 91, 87, 88), deepest)).toBeNull();
        expect(zones.zoneInvalidation(dbr(), next(90, 91, 87, 87.5), deepest).reason).toBe('close beyond distal');
    });

    test('a supply close exactly on the distal line is "deeper than", and beyond it is "beyond distal"', () => {
        const rbd = only(find(f.RBD)); // proximal 109, distal 113
        const bar = (close) => f.RBD.concat([f.bar(6, 100, 114, 99, close)]);
        expect(zones.zoneInvalidation(rbd, bar(113), P).reason).toBe('close deeper than invalidateDepth');
        expect(zones.zoneInvalidation(rbd, bar(113.5), P).reason).toBe('close beyond distal');
        expect(zones.zoneInvalidation(rbd, bar(113), createParams({invalidateDepth: 1}))).toBeNull();
    });

    test('bars up to and including the first leg-out candle are never checked', () => {
        // A made-up zone whose lines sit above every bar: bars at or before the first leg-out time must not end it
        const zone = Object.assign([f.DBR[2]], {zoneType: 'demand', proximal: 120, distal: 110,
            firstLegOutTime: f.bar(4).time});
        expect(zones.zoneInvalidation(zone, f.DBR.slice(0, 5), P)).toBeNull();
        expect(zones.zoneInvalidation(zone, f.DBR, P)).toEqual({time: f.bar(5).time, close: 111, reason:
            'close deeper than invalidateDepth'});
    });

    test('the first bar after the leg-out that invalidates is the one reported, later bars are not read', () => {
        const bars = f.DBR.concat([f.bar(6, 111, 112, 84, 85), f.bar(7, 85, 86, 70, 71)]);
        expect(zones.zoneInvalidation(dbr(), bars, P)).toEqual(
            {time: f.bar(6).time, close: 85, reason: 'close beyond distal'});
    });

    test('a zone with no height is not invalidated by a close on its line, but is by one beyond it', () => {
        const flat = Object.assign([f.DBR[2]], {zoneType: 'demand', proximal: 90, distal: 90,
            firstLegOutTime: f.bar(4).time});
        expect(zones.zoneInvalidation(flat, f.DBR.concat([f.bar(6, 91, 92, 89, 90)]), P)).toBeNull();
        expect(zones.zoneInvalidation(flat, f.DBR.concat([f.bar(6, 91, 92, 89, 89.5)]), P).reason)
            .toBe('close beyond distal');
    });
});

describe('updateZoneMap with a scan start', () => {
    test('previous zones from the scan start on are not kept: the bars are scanned for them again', () => {
        const old = Object.assign([f.bar(1)], {zoneType: 'demand', legInStartTime: f.bar(0).time});
        const previous = new Map([[f.bar(1).time, old], [f.bar(2).time, old]]);
        // Scan start at bar 2's time: the zone keyed at bar 1 stays, the one keyed at bar 2 is replaced by the scan
        const out = zones.updateZoneMap(previous, f.DBR, f.bar(2).time, P);
        expect([...out.zones.keys()].map(idx)).toEqual([1, 2]);
        expect(out.zones.get(f.bar(1).time)).toBe(old);
        expect(out.zones.get(f.bar(2).time)).not.toBe(old);
    });

    test('a previous zone keyed exactly at the scan start is dropped when the scan no longer finds it', () => {
        const old = Object.assign([f.bar(1)], {zoneType: 'demand', legInStartTime: f.bar(0).time});
        const bars = [boring(5), boring(6)];
        const out = zones.updateZoneMap(new Map([[f.bar(1).time, old]]), bars, f.bar(1).time, P);
        expect(out.zones.size).toBe(0);
        const before = zones.updateZoneMap(new Map([[f.bar(1).time, old]]), bars, f.bar(2).time, P);
        expect([...before.zones.values()]).toEqual([old]);
    });

    test('with no scan start no previous zone is kept', () => {
        const old = Object.assign([f.bar(1)], {zoneType: 'demand', legInStartTime: f.bar(0).time});
        const out = zones.updateZoneMap(new Map([[f.bar(1).time, old]]), f.DBR, undefined, P);
        expect([...out.zones.keys()].map(idx)).toEqual([2]);
    });
});

describe('the zone registry (issue #134)', () => {
    const zone = (t) => Object.assign([{time: t}], {zoneType: 'demand'});
    const hit = (time) => ({time: time, close: 1, reason: 'x'});

    test('a new structure has no invalidation and nothing pending, and the entry is returned', () => {
        const registry = new zones.ZoneRegistry();
        const z = zone(5);
        const entry = registry.setZone(5, z);
        expect(entry).toEqual({zone: z, invalidation: null, pendingFrom: null});
        expect(registry.get(5)).toBe(entry);
        expect(registry.size).toBe(1);
        expect(registry.pending.size).toBe(0);
    });

    test('setZone again replaces the zone and keeps the invalidation, the pending bar and the size', () => {
        const registry = new zones.ZoneRegistry();
        registry.setZone(5, zone(5));
        registry.settle(5, hit(9), [{time: 9}]);
        const z = zone(5);
        const entry = registry.setZone(5, z);
        expect(entry.zone).toBe(z);
        expect(entry.invalidation).toEqual(hit(9));
        expect(entry.pendingFrom).toBe(9);
        expect(registry.size).toBe(1);
    });

    test('keys stay ascending whatever the insert order, and keysBetween is from inclusive, to exclusive', () => {
        const registry = new zones.ZoneRegistry();
        const order = [50, 10, 40, 20, 60, 30, 70, 5, 45];
        order.forEach((key) => registry.setZone(key, zone(key)));
        const sorted = order.slice().sort((a, b) => a - b);
        expect(registry.keysBetween(-Infinity, Infinity)).toEqual(sorted);
        for (const from of [0, 5, 6, 10, 11, 45, 70, 71]) {
            for (const to of [5, 6, 10, 46, 70, 71, 100]) {
                expect(registry.keysBetween(from, to)).toEqual(sorted.filter((k) => k >= from && k < to));
            }
        }
        expect(registry.keysBetween(46, 46)).toEqual([]);
    });

    test('deleteFromExcept forgets only keys at or after `from` that are not kept, and their pending marks', () => {
        const registry = new zones.ZoneRegistry();
        [10, 20, 30, 40].forEach((key) => registry.setZone(key, zone(key)));
        registry.settle(30, null, [{time: 99}]);
        registry.settle(40, null, [{time: 99}]);
        expect([...registry.pending].sort()).toEqual([30, 40]);
        registry.deleteFromExcept(20, new Set([40, 10]));
        // 10 is before `from` (kept anyway), 20 and 30 are forgotten, 40 is kept
        expect(registry.keysBetween(-Infinity, Infinity)).toEqual([10, 40]);
        expect(registry.get(20)).toBeUndefined();
        expect(registry.get(30)).toBeUndefined();
        expect(registry.get(40)).toBeDefined();
        expect([...registry.pending]).toEqual([40]);
        expect(registry.size).toBe(2);
    });

    test('settle: a first invalidating bar that is not the newest is final', () => {
        const registry = new zones.ZoneRegistry();
        registry.setZone(1, zone(1));
        registry.settle(1, hit(4), [{time: 4}, {time: 5}]);
        expect(registry.get(1)).toMatchObject({invalidation: hit(4), pendingFrom: null});
        expect(registry.pending.has(1)).toBe(false);
    });

    test('settle: an invalidating bar that is the newest may still change, so it is pending from that bar', () => {
        const registry = new zones.ZoneRegistry();
        registry.setZone(1, zone(1));
        registry.settle(1, hit(5), [{time: 4}, {time: 5}]);
        expect(registry.get(1)).toMatchObject({invalidation: hit(5), pendingFrom: 5});
        expect(registry.pending.has(1)).toBe(true);
        // The newest bar then moves on: the invalidation is final
        registry.settle(1, hit(5), [{time: 4}, {time: 5}, {time: 6}]);
        expect(registry.get(1).pendingFrom).toBeNull();
        expect(registry.pending.has(1)).toBe(false);
    });

    test('settle: no invalidation is pending from the newest bar, and keeps its mark when there are no bars', () => {
        const registry = new zones.ZoneRegistry();
        registry.setZone(1, zone(1));
        registry.settle(1, null, [{time: 4}, {time: 7}]);
        expect(registry.get(1)).toMatchObject({invalidation: null, pendingFrom: 7});
        expect(registry.pending.has(1)).toBe(true);
        registry.settle(1, null, []);
        expect(registry.get(1)).toMatchObject({invalidation: null, pendingFrom: 7});
        expect(registry.pending.has(1)).toBe(true);
        const fresh = new zones.ZoneRegistry();
        fresh.setZone(2, zone(2));
        fresh.settle(2, null, []);
        expect(fresh.get(2).pendingFrom).toBeNull();
        expect(fresh.pending.has(2)).toBe(false);
    });

    test('markValid clears the invalidation and the pending mark', () => {
        const registry = new zones.ZoneRegistry();
        registry.setZone(1, zone(1));
        registry.settle(1, hit(5), [{time: 5}]);
        registry.markValid(1);
        expect(registry.get(1)).toMatchObject({invalidation: null, pendingFrom: null});
        expect(registry.pending.size).toBe(0);
    });

    test('recheckPending reads the bars from the pending bar on, and only those', () => {
        const registry = new zones.ZoneRegistry();
        // A demand structure whose first leg-out candle is bar 4: proximal 92, distal 88
        const demand = only(find(f.DBR));
        registry.setZone(demand[0].time, demand);
        // Bar 5 is already counted (pending from 6); bar 6 (a close beyond the distal line) is read, bar 5's close
        // of 85 is not, because it is before the pending bar
        const bars = f.DBR.concat([f.bar(6, 111, 112, 84, 85), f.bar(7, 85, 86, 84, 85.5)]);
        const key = demand[0].time;
        registry.get(key).pendingFrom = f.bar(7).time;
        registry.pending.add(key);
        registry.recheckPending(bars, P);
        // Bar 7 closes at 85.5: beyond the distal line, found from bar 7 on; bar 6 was not read
        expect(registry.get(key).invalidation).toEqual(
            {time: f.bar(7).time, close: 85.5, reason: 'close beyond distal'});
        expect(registry.pending.has(key)).toBe(true);
        // Nothing pending: nothing changes
        const other = new zones.ZoneRegistry();
        other.setZone(1, zone(1));
        other.recheckPending(bars, P);
        expect(other.get(1)).toMatchObject({invalidation: null, pendingFrom: null});
    });

    test('recheckPending with a pending bar that is not final yet keeps it pending, one that moved on settles', () => {
        const registry = new zones.ZoneRegistry();
        const demand = only(find(f.DBR));
        const key = demand[0].time;
        registry.setZone(key, demand);
        registry.settle(key, null, f.DBR);
        expect(registry.get(key).pendingFrom).toBe(f.bar(5).time);
        registry.recheckPending(f.DBR, P);
        expect(registry.get(key).pendingFrom).toBe(f.bar(5).time);
        registry.recheckPending(f.DBR.concat([f.bar(6, 111, 112, 109, 110)]), P);
        expect(registry.get(key)).toMatchObject({invalidation: null, pendingFrom: f.bar(6).time});
    });
});

describe('getStructureBoundary', () => {
    const up = (i) => f.bar(i, 100, 111, 99, 110);

    test('the start of the newest exciting run that is between boring bars, the newest bar excluded', () => {
        expect(zones.getStructureBoundary([boring(0), up(1), up(2), boring(3), boring(4)], P)).toBe(f.bar(1).time);
        // The newest of two runs is taken, the whole run counts (start walks back to its first bar)
        expect(zones.getStructureBoundary([boring(0), up(1), boring(2), up(3), up(4), up(5), boring(6), boring(7)], P))
            .toBe(f.bar(3).time);
        // A run whose following boring bar is the newest bar may still change: the one before it is taken
        expect(zones.getStructureBoundary([boring(0), up(1), boring(2), up(3), boring(4)], P)).toBe(f.bar(1).time);
    });

    test('a run that starts the series has no boring bar before it, so it is no boundary', () => {
        expect(zones.getStructureBoundary([up(0), up(1), boring(2), boring(3)], P)).toBeUndefined();
        // Bar 1 is the first exciting bar after a boring bar 0, and bar 2 the boring bar that ends it
        expect(zones.getStructureBoundary([boring(0), up(1), boring(2), boring(3)], P)).toBe(f.bar(1).time);
    });

    test('a two-bar series, or bars with no boring bar after an exciting one, have no boundary', () => {
        expect(zones.getStructureBoundary([boring(0), up(1)], P)).toBeUndefined();
        expect(zones.getStructureBoundary([up(0), boring(1), boring(2)], P)).toBeUndefined();
        expect(zones.getStructureBoundary([boring(0), boring(1), boring(2), boring(3)], P)).toBeUndefined();
        expect(zones.getStructureBoundary([up(0), up(1), up(2), up(3)], P)).toBeUndefined();
    });

    test('the exciting fraction in the parameters decides what is a boring bar', () => {
        // Body 3 of range 4: exciting at 0.5, boring at 0.8
        const mid = (i) => f.bar(i, 100, 104, 100, 103);
        const bars = [mid(0), up(1), mid(2), mid(3)];
        expect(zones.getStructureBoundary(bars, P)).toBeUndefined();
        expect(zones.getStructureBoundary(bars, createParams({excitingBodyFraction: 0.8}))).toBe(f.bar(1).time);
    });
});

describe('zone selection edges', () => {
    const z = (t) => [{time: t}];

    test('getNewestBaseTime is the largest key, whatever the insert order', () => {
        expect(zones.getNewestBaseTime(new Map([[5, z(5)], [30, z(30)], [7, z(7)]]))).toBe(30);
        expect(zones.getNewestBaseTime(new Map([[30, z(30)], [5, z(5)]]))).toBe(30);
        expect(zones.getNewestBaseTime(new Map([[-4, z(-4)], [-9, z(-9)]]))).toBe(-4);
        expect(zones.getNewestBaseTime(new Map())).toBeUndefined();
    });

    test('a key that is not a finite number is settled by the numeric sort', () => {
        expect(zones.getNewestBaseTime(new Map([[3, z(3)], ['10', z(10)]]))).toBe('10');
        expect(zones.getNewestBaseTime(new Map([[3, z(3)], [Infinity, z(0)], [8, z(8)]]))).toBe(Infinity);
        expect(zones.getNewestBaseTime(new Map([[40, z(40)], [3, z(3)], ['10', z(10)]]))).toBe(40);
    });

    test('NaN among the keys goes to the numeric sort, which treats a NaN comparison as a tie', () => {
        expect(zones.getNewestBaseTime(new Map([[3, z(3)], [NaN, z(0)]]))).toBeNaN();
        expect(zones.getNewestBaseTime(new Map([[NaN, z(0)], [3, z(3)]]))).toBe(3);
        expect(zones.getNewestBaseTime(new Map([[NaN, z(0)], [Infinity, z(1)]]))).toBe(Infinity);
        expect(zones.getNewestBaseTime(new Map([[NaN, z(0)], [-Infinity, z(1)]]))).toBe(-Infinity);
    });

    test('getLatestZone takes the last key in the engine\'s string order, "key," compared as text', () => {
        const a = z(9);
        const b = z(10);
        const c = z(100);
        // "9," sorts after "100," and "100," after "10,": the string order, as `[...entries].sort()` gave
        expect(zones.getLatestZone(new Map([[9, a], [10, b], [100, c]]))).toBe(a);
        expect(zones.getLatestZone(new Map([[100, c], [10, b]]))).toBe(c);
        expect(zones.getLatestZone(new Map([[10, b]]))).toBe(b);
        expect(zones.getLatestZone(new Map([[20, a], [10, b]]))).toBe(a);
        // The last key wins whatever the insert order
        expect(zones.getLatestZone(new Map([[10, b], [20, a]]))).toBe(a);
        expect(zones.getLatestZone(new Map([[10, b], [100, c]]))).toBe(c);
        expect(zones.getLatestZone(new Map([[100, c], [9, a]]))).toBe(a);
    });

    test('getOpposingZoneFrom walks back from the last key to the first zone that starts before the time', () => {
        const [a, b, c] = [z(1000), z(2000), z(3000)];
        const map = new Map([[1000, a], [2000, b], [3000, c]]);
        expect(zones.getOpposingZoneFrom(map, 3000)).toBe(b);
        expect(zones.getOpposingZoneFrom(map, 3001)).toBe(c);
        expect(zones.getOpposingZoneFrom(map, 2001)).toBe(b);
        expect(zones.getOpposingZoneFrom(map, 1001)).toBe(a);
        // None starts before: the first zone in the key order
        expect(zones.getOpposingZoneFrom(map, 1000)).toBe(a);
        expect(zones.getOpposingZoneFrom(map, 5)).toBe(a);
        // Insert order does not matter
        expect(zones.getOpposingZoneFrom(new Map([[3000, c], [1000, a], [2000, b]]), 2500)).toBe(b);
        expect(zones.getOpposingZoneFrom(new Map([[3000, c], [1000, a], [2000, b]]), 5)).toBe(a);
        expect(zones.getOpposingZoneFrom(new Map([[2000, b]]), 5)).toBe(b);
        // The latest key before the time wins even when a lower key comes later in the insert order
        expect(zones.getOpposingZoneFrom(new Map([[2000, b], [1000, a], [3000, c]]), 2500)).toBe(b);
        expect(zones.getOpposingZoneFrom(new Map([[2000, b], [1000, a], [3000, c]]), 5)).toBe(a);
        expect(zones.getOpposingZoneFrom(new Map(), 5)).toBe(false);
    });

    test('getOpposingZoneFrom compares a zone by its first bar time, not by its key', () => {
        const early = [{time: 10}];
        const late = [{time: 900}];
        // Keys say late > early; the first bars say the same, but a zone keyed late may start before the time
        const map = new Map([[100, early], [200, late]]);
        expect(zones.getOpposingZoneFrom(map, 500)).toBe(early);
        expect(zones.getOpposingZoneFrom(map, 901)).toBe(late);
        expect(zones.getOpposingZoneFrom(new Map([[100, late], [200, early]]), 500)).toBe(early);
    });
});

// ---- The bounded zone update gives the zones and invalidations of a scan of every bar ----

function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Bars in runs of exciting and boring candles in random directions, so zones form, break and form again. */
function randomBars(seed, count) {
    const rnd = mulberry32(seed);
    const bars = [];
    let price = 1000;
    let remaining = 0;
    let exciting = false;
    let direction = 1;
    for (let i = 0; i < count; i++) {
        if (remaining === 0) {
            exciting = !exciting;
            remaining = 1 + Math.floor(rnd() * (exciting ? 3 : 4));
            direction = rnd() < 0.5 ? 1 : -1;
        }
        remaining--;
        const range = 4 + Math.floor(rnd() * 8);
        const body = Math.round(range * (exciting ? 0.6 + rnd() * 0.4 : rnd() * 0.5) * 2) / 2;
        const move = body * (exciting || rnd() < 0.5 ? direction : -direction);
        const high = Math.max(price, price + move) + Math.floor((range - body) * rnd());
        const close = price + move;
        bars.push(f.bar(i, price, high, high - range, close));
        price = close;
    }
    return bars;
}

describe('bounded zone update', () => {
    const props = (zone) => ({bars: zone.map((b) => b.time), zoneType: zone.zoneType, pattern: zone.pattern,
        proximal: zone.proximal, distal: zone.distal, legInStartTime: zone.legInStartTime,
        firstLegOutTime: zone.firstLegOutTime, legOutEndTime: zone.legOutEndTime});
    const mapProps = (map) => [...map].map(([key, zone]) => [key, props(zone)]);
    const invalidatedProps = (list) => list.map((r) => [r.key, props(r.zone), r.time, r.close, r.reason]);
    const forget = (removedKeys, before) => {
        for (const key of removedKeys) {
            if (key < before) {
                removedKeys.delete(key);
            }
        }
    };

    test('gives the zones and invalidations of a scan of every bar, while bars before the cut are evicted', () => {
        const seen = {zones: 0, invalidated: 0, emulated: 0, revised: 0};
        for (const seed of [1, 2, 3]) {
            const rnd = mulberry32(seed + 100);
            const source = randomBars(seed, 700);
            const all = [];
            let held = [];
            const ref = {zones: new Map(), removed: new Set()};
            const bnd = {zones: new Map(), removed: new Set(), registry: new zones.ZoneRegistry(), cut: -Infinity};
            for (let i = 0; i < source.length; i++) {
                if (i > 0 && rnd() < 0.25) {
                    // The newest bar changes once more before the next bar arrives
                    const last = all[all.length - 1];
                    const changed = rnd() < 0.5 ?
                        Object.assign({}, last, {close: rnd() < 0.5 ? last.high : last.low}) :
                        Object.assign({}, last, {close: last.open + (last.close - last.open) * 0.2});
                    all[all.length - 1] = changed;
                    held[held.length - 1] = changed;
                    seen.revised++;
                }
                all.push(source[i]);
                held.push(source[i]);

                const refStart = zones.getScanStartTime(ref.zones);
                const refUpdate = zones.updateZoneMap(ref.zones, all.filter((b) => refStart === undefined ||
                    b.time >= refStart), refStart, P, ref.removed);
                refUpdate.invalidated.forEach((r) => ref.removed.add(r.key));
                const refNext = zones.getScanStartTime(refUpdate.zones);
                forget(ref.removed, refNext !== undefined ? refNext : all[0].time);
                ref.zones = refUpdate.zones;

                const start = zones.getScanStartTime(bnd.zones);
                const from = Math.max(start === undefined ? -Infinity : start, bnd.cut);
                if ((start === undefined ? -Infinity : start) < bnd.cut) {
                    seen.emulated++;
                }
                const update = zones.updateZoneMapBounded(bnd.zones, held.filter((b) => b.time >= from), start,
                    bnd.cut, bnd.registry, P, bnd.removed);
                update.invalidated.forEach((r) => bnd.removed.add(r.key));
                const next = zones.getScanStartTime(update.zones);
                const nextCut = next !== undefined ? next :
                    zones.getStructureBoundary(held.filter((b) => b.time >= from), P);
                if (nextCut !== undefined && nextCut > bnd.cut) {
                    bnd.cut = nextCut;
                }
                forget(bnd.removed, next !== undefined ? next : all[0].time);
                bnd.zones = update.zones;
                held = held.filter((b) => b.time >= bnd.cut);

                expect(mapProps(update.zones)).toEqual(mapProps(refUpdate.zones));
                expect(invalidatedProps(update.invalidated)).toEqual(invalidatedProps(refUpdate.invalidated));
                seen.zones += update.zones.size;
                seen.invalidated += update.invalidated.length;
            }
            expect(held.length).toBeLessThan(all.length / 4);
        }
        // The runs really did exercise zones, breaks, scans that start below the cut and revised newest bars
        expect(seen.zones).toBeGreaterThan(500);
        expect(seen.invalidated).toBeGreaterThan(20);
        expect(seen.emulated).toBeGreaterThan(20);
        expect(seen.revised).toBeGreaterThan(500);
    });

    test('a removed structure whose invalidation rested on the newest bar is final once a later bar arrives', () => {
        const registry = new zones.ZoneRegistry();
        const demand = only(find(f.DBR));
        const key = demand[0].time;
        const bar6 = f.bar(6, 111, 112, 84, 85);
        registry.setZone(key, demand);
        registry.settle(key, zones.zoneInvalidation(demand, f.DBR.concat([bar6]), P), f.DBR.concat([bar6]));
        expect(registry.get(key).pendingFrom).toBe(bar6.time);
        const bars = f.DBR.concat([bar6, f.bar(7, 85, 86, 84, 85.5)]);
        zones.updateZoneMapBounded(new Map(), bars, undefined, -Infinity, registry, P, new Set([key]));
        expect(registry.get(key)).toMatchObject({invalidation: {time: bar6.time, reason: 'close beyond distal'},
            pendingFrom: null});
        expect(registry.pending.size).toBe(0);
    });

    test('a zone the update keeps is marked valid in the registry, clearing what was pending', () => {
        const registry = new zones.ZoneRegistry();
        const demand = only(find(f.DBR));
        const key = demand[0].time;
        registry.setZone(key, demand);
        registry.settle(key, null, f.DBR);
        expect(registry.pending.has(key)).toBe(true);
        const update = zones.updateZoneMapBounded(new Map([[key, demand]]), f.DBR, f.bar(0).time, -Infinity,
            registry, P, new Set());
        expect([...update.zones.keys()]).toEqual([key]);
        expect(registry.get(key)).toMatchObject({invalidation: null, pendingFrom: null});
        expect(registry.pending.size).toBe(0);
    });

    test('a previous zone keyed exactly at the scan start is dropped when the held bars no longer find it', () => {
        const old = Object.assign([f.bar(1)], {zoneType: 'demand', legInStartTime: f.bar(0).time});
        const registry = new zones.ZoneRegistry();
        const update = zones.updateZoneMapBounded(new Map([[f.bar(1).time, old]]), [boring(5), boring(6)],
            f.bar(1).time, -Infinity, registry, P, new Set());
        expect(update.zones.size).toBe(0);
        expect(update.invalidated).toEqual([]);
    });

    test('a zone map or a removed key the registry has not seen yet is taken in', () => {
        const bars = randomBars(21, 300);
        const first = zones.updateZoneMap(new Map(), bars, undefined, P);
        expect(first.zones.size).toBeGreaterThan(1);
        const registry = new zones.ZoneRegistry();
        const keys = [...first.zones.keys()];
        const lastKey = keys[keys.length - 1];
        const start = zones.getScanStartTime(first.zones);
        const update = zones.updateZoneMapBounded(first.zones, bars.filter((b) => b.time >= start), start,
            -Infinity, registry, P, new Set([lastKey]));
        for (const key of update.zones.keys()) {
            expect(registry.get(key).invalidation).toBeNull();
        }
        const entry = registry.get(lastKey);
        expect(entry.invalidation !== null || registry.pending.has(lastKey)).toBe(true);
        expect(update.zones.has(lastKey)).toBe(false);
    });
});
