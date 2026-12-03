/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Bounded bar maps (issue #134). The engine no longer keeps every bar from its oldest zone onward: each reader of old
 * bars stores what it needs, carries incremental state, or reads a window the rule bounds, and the bar maps evict the
 * rest. Nothing here may change a result, so every reader is checked against what it gave with every bar, and a long
 * replay is run twice, evicting and keeping every bar, and must give the same ledger and the same order calls.
 */

const zones = require('../src/engine/zones');
const exits = require('../src/engine/exits');
const trend = require('../src/engine/trend');
const freshness = require('../src/engine/freshness');
const {DEFAULT_PARAMS} = require('../src/engine/params');
const {mulberry32, syntheticBars, syntheticReplay} = require('./fixtures/replay-synthetic');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const TradingLogic = require('../src/tradinglogic');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF, ITF, INSTRUMENT} = require('./fixtures/harness');

const P = DEFAULT_PARAMS;

// ---- The zone selections before #134, kept here as the reference for the one-pass versions ----

function sortedLatestZone(map) {
    let desc = Array.from(new Map([...map.entries()].sort()).values());
    let zone = desc.pop();
    return zone ? zone : false;
}

function sortedOpposingZone(map, zoneFirstTime) {
    let desc = Array.from(new Map([...map.entries()].sort()).values());
    let zone = false;
    if (desc.length > 0) {
        do {
            zone = desc.pop();
        } while (desc.length > 0 && zone[0].time >= zoneFirstTime);
    }
    return zone;
}

function sortedNewestKey(map) {
    return Array.from(map.keys()).sort((a, b) => a - b).pop();
}

describe('zone selection in one pass gives what the sorts gave', () => {
    test('random zone maps: latest zone, opposing zone and newest key', () => {
        const rnd = mulberry32(134);
        for (let round = 0; round < 300; round++) {
            const map = new Map();
            const n = Math.floor(rnd() * 12);
            // Mixed key lengths, so the string order of the old sort differs from the numeric order
            const scale = round % 3 === 0 ? 1e12 : (round % 3 === 1 ? 1 : 1000);
            for (let i = 0; i < n; i++) {
                const key = Math.floor(rnd() * 5000) * (rnd() < 0.3 ? 10 : 1) + (round % 3 === 0 ? scale : 0);
                map.set(key, [{time: key + Math.floor(rnd() * 3)}]);
            }
            expect(zones.getLatestZone(map)).toBe(sortedLatestZone(map));
            expect(zones.getNewestBaseTime(map)).toBe(sortedNewestKey(map));
            for (const first of [0, 2500, 1e12 + 2500, Infinity]) {
                expect(zones.getOpposingZoneFrom(map, first)).toBe(sortedOpposingZone(map, first));
            }
        }
    });

    test('a key that is not a finite number falls back to the numeric sort', () => {
        const map = new Map([[3, [{time: 3}]], ['10', [{time: 10}]], [NaN, [{time: 0}]]]);
        expect(zones.getNewestBaseTime(map)).toBe(sortedNewestKey(map));
        expect(zones.getNewestBaseTime(new Map())).toBeUndefined();
        expect(zones.getLatestZone(new Map())).toBe(false);
        expect(zones.getOpposingZoneFrom(new Map(), 5)).toBe(false);
    });
});

// ---- Confirmation tracker ----

describe('confirmation tracker', () => {
    // Random closed bars around a zone (proximal 100, distal 90 for a buy; mirrored for a sell)
    function randomBars(rnd, n) {
        const bars = [];
        for (let i = 0; i < n; i++) {
            const close = 85 + rnd() * 30;
            const low = close - rnd() * 8;
            const high = close + rnd() * 8;
            bars.push({time: 1000 + i, open: close, high: high, low: low, close: close});
        }
        return bars;
    }

    test('gives confirmationEntry\'s answer for every prefix, reading each bar once', () => {
        const rnd = mulberry32(7);
        for (let round = 0; round < 400; round++) {
            const bars = randomBars(rnd, 3 + Math.floor(rnd() * 25));
            const buy = rnd() < 0.5;
            const direction = buy ? 'buy' : 'sell';
            const proximal = buy ? 100 : 90;
            const distal = buy ? 90 : 100;
            const baseEnd = bars[Math.floor(rnd() * 3)].time;
            const tracker = exits.createConfirmationTracker(direction, proximal, distal, baseEnd);
            for (let n = 1; n <= bars.length; n++) {
                const closed = bars.slice(0, n);
                const afterBase = closed.filter((bar) => bar.time > baseEnd);
                const expected = exits.confirmationEntry(direction, proximal, distal, afterBase.slice(1));
                // The tracker is given only the bars from its last one on, as an evicting map would hold them
                const held = closed.filter((bar) => bar.time >= tracker.lastTime);
                if (rnd() < 0.5) {
                    exits.advanceConfirmationTracker(tracker, held);
                }
                expect(exits.confirmationFromTracker(tracker, held)).toEqual(expected);
            }
        }
    });

    test('applySpecPlan uses market.confirmEntry when it is given', () => {
        const p = Object.assign({}, P, {entryMode: 'confirmation'});
        const bo = {direction: 'buy', entry: {price: 100}, stop: {price: 90}, target: {price: 130}};
        const calls = [];
        const market = {tick: 0.5, atr: 0, barsAfterLegOut: [], orderTypes: {buymarket: 'market'},
            confirmEntry: (...args) => {
                calls.push(args);
                return {price: 101, time: 5};
            }};
        expect(exits.applySpecPlan(bo, p, market)).toBe(bo);
        expect(calls).toEqual([['buy', 100, 90]]);
        expect(bo.entry.price).toBe(101);
        expect(bo.confirmedBarTime).toBe(5);
    });
});

// ---- Trend window ----

describe('trend window', () => {
    function itfBars(seed, n) {
        return syntheticBars(seed, n).map((b) => Object.assign({}, b));
    }

    test('the trend from the bars kept equals the trend from every bar, bar after bar', () => {
        for (const seed of [1, 2, 3, 4, 5]) {
            const all = itfBars(seed, 1500);
            const rnd = mulberry32(seed);
            let from = 0;
            let window = [];
            for (let i = 0; i < all.length; i++) {
                // The newest bar may still change before the next one arrives
                if (i > 0 && rnd() < 0.3) {
                    const last = all[i - 1];
                    const changed = Object.assign({}, last, {high: last.high + 3, low: last.low - 3});
                    all[i - 1] = changed;
                    window[window.length - 1] = changed;
                }
                window.push(all[i]);
                const expected = trend.determineTrendSpec(all.slice(0, i + 1), P);
                expect(trend.determineTrendSpec(window, P)).toEqual(expected);
                // Evict what the next call cannot read
                from = trend.specRetainFromIndex(window, P);
                window = window.slice(from);
            }
            // The window stayed far smaller than the series
            expect(window.length).toBeLessThan(200);
        }
    });

    test('fewer than three pivots of a side keeps every bar', () => {
        expect(trend.specRetainFromIndex([])).toBe(0);
        expect(trend.specRetainFromIndex('x', P)).toBe(0);
        const flatUp = Array.from({length: 40}, (_, i) => ({time: i, high: i, low: i - 1, open: i, close: i}));
        expect(trend.specRetainFromIndex(flatUp, P)).toBe(0);
        expect(trend.specRetainFromIndex(itfBars(3, 300), Object.assign({}, P, {pivotLen: 0, atrPeriod: 0})))
            .toBeGreaterThan(0);
    });
});

// ---- Zone registry and the bounded zone update ----

describe('bounded zone update', () => {
    function props(zone) {
        return {bars: zone.map((b) => b.time), zoneType: zone.zoneType, pattern: zone.pattern,
            proximal: zone.proximal, distal: zone.distal, legInStartTime: zone.legInStartTime,
            firstLegOutTime: zone.firstLegOutTime, legOutEndTime: zone.legOutEndTime};
    }

    function mapProps(map) {
        return [...map].map(([key, zone]) => [key, props(zone)]);
    }

    function invalidatedProps(list) {
        return list.map((r) => [r.key, props(r.zone), r.time, r.close, r.reason]);
    }

    function forget(removedKeys, before) {
        for (const key of removedKeys) {
            if (key < before) {
                removedKeys.delete(key);
            }
        }
    }

    test('gives the zones and invalidations of a scan of every bar, while bars before the cut are evicted', () => {
        let emulated = 0;
        for (const seed of [11, 12, 13, 14, 15, 16]) {
            const rnd = mulberry32(seed);
            const source = syntheticBars(seed, 3000).map((b) => Object.assign({}, b));
            const all = [];
            let held = [];
            const ref = {zones: new Map(), removed: new Set()};
            const bnd = {zones: new Map(), removed: new Set(), registry: new zones.ZoneRegistry(), cut: -Infinity};
            for (let i = 0; i < source.length; i++) {
                if (i > 0 && rnd() < 0.2) {
                    // The newest bar changes once more before the next bar arrives
                    const last = all[all.length - 1];
                    const changed = rnd() < 0.5 ?
                        Object.assign({}, last, {close: rnd() < 0.5 ? last.high : last.low}) :
                        Object.assign({}, last, {close: last.open + (last.close - last.open) * 0.2});
                    all[all.length - 1] = changed;
                    held[held.length - 1] = changed;
                }
                all.push(source[i]);
                held.push(source[i]);

                // The reference: every bar, as updateSpecZoneMap did before #134
                const refStart = zones.getScanStartTime(ref.zones);
                const refUpdate = zones.updateZoneMap(ref.zones, all.filter((b) => refStart === undefined ||
                    b.time >= refStart), refStart, P, ref.removed);
                refUpdate.invalidated.forEach((r) => ref.removed.add(r.key));
                const refNext = zones.getScanStartTime(refUpdate.zones);
                forget(ref.removed, refNext !== undefined ? refNext : all[0].time);
                ref.zones = refUpdate.zones;

                // Bounded: only the bars from the cut on
                const start = zones.getScanStartTime(bnd.zones);
                const from = Math.max(start === undefined ? -Infinity : start, bnd.cut);
                if ((start === undefined ? -Infinity : start) < bnd.cut) {
                    emulated++;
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
            }
            expect(held.length).toBeLessThan(all.length / 10);
        }
        // The scan started below the cut (the newest zone was removed) many times
        expect(emulated).toBeGreaterThan(50);
    });

    test('a zone map or a removed key the registry has not seen yet is taken in', () => {
        const bars = syntheticBars(21, 400);
        const first = zones.updateZoneMap(new Map(), bars, undefined, P);
        expect(first.zones.size).toBeGreaterThan(1);
        const registry = new zones.ZoneRegistry();
        const keys = [...first.zones.keys()];
        const removed = new Set([keys[keys.length - 1]]);
        const start = zones.getScanStartTime(first.zones);
        const update = zones.updateZoneMapBounded(first.zones, bars.filter((b) => b.time >= start), start,
            -Infinity, registry, P, removed);
        // Every kept zone is now in the registry, valid; the removed key is recorded with its check
        for (const key of update.zones.keys()) {
            expect(registry.get(key).invalidation).toBeNull();
        }
        const entry = registry.get(keys[keys.length - 1]);
        expect(entry.invalidation !== null || registry.pending.has(keys[keys.length - 1])).toBe(true);
    });

    test('the registry keeps its keys in order and forgets structures a scan no longer finds', () => {
        const registry = new zones.ZoneRegistry();
        const zone = (t) => Object.assign([{time: t}], {zoneType: 'demand'});
        registry.setZone(30, zone(30));
        registry.setZone(10, zone(10));
        registry.setZone(20, zone(20));
        registry.get(20).invalidation = {time: 25, close: 1, reason: 'x'};
        registry.setZone(20, zone(20));
        expect(registry.get(20).invalidation).toEqual({time: 25, close: 1, reason: 'x'});
        expect(registry.size).toBe(3);
        expect(registry.keysBetween(10, 30)).toEqual([10, 20]);
        registry.deleteFromExcept(20, new Set([30]));
        expect(registry.keysBetween(-Infinity, Infinity)).toEqual([10, 30]);
        expect(registry.get(20)).toBeUndefined();
    });

    test('a structure boundary is the start of an exciting run between boring bars, the newest bar excluded', () => {
        const boring = (i) => f.bar(i, 100, 103, 97, 100.5);
        const up = (i) => f.bar(i, 100, 111, 99, 110);
        expect(zones.getStructureBoundary([boring(0), up(1), up(2), boring(3), boring(4)], P)).toBe(f.bar(1).time);
        // The boring bar after the run is the newest bar: it may still change
        expect(zones.getStructureBoundary([boring(0), up(1), boring(2)], P)).toBeUndefined();
        // A run at the start of the bars has no boring bar before it
        expect(zones.getStructureBoundary([up(0), up(1), boring(2), boring(3)], P)).toBeUndefined();
        expect(zones.getStructureBoundary([], P)).toBeUndefined();
    });
});

describe('freshness.oldestTimeNeeded', () => {
    test('the counter\'s last bar, or the start of counting', () => {
        const zone = Object.assign([f.bar(2, 92, 94, 89, 91), f.bar(3, 91, 93, 88, 92)],
            {zoneType: 'demand', proximal: 92, distal: 88, legOutEndTime: f.bar(5).time});
        expect(freshness.oldestTimeNeeded(zone, P, new Map())).toBe(f.bar(5).time);
        expect(freshness.oldestTimeNeeded(zone, P)).toBe(f.bar(5).time);
        const trackers = new Map();
        freshness.visitsOf(zone, [f.bar(6, 100, 101, 99, 100), f.bar(7, 100, 101, 99, 100)], P, trackers);
        expect(freshness.oldestTimeNeeded(zone, P, trackers)).toBe(f.bar(7).time);
        // The signature is reused for the same zone and settings, and built again when one of them changes
        expect(freshness.oldestTimeNeeded(zone, Object.assign({}, P, {freshnessTouch: 'body'}), trackers))
            .toBe(f.bar(5).time);
        // A counter built for other lines is replaced, so counting starts again
        const moved = Object.assign([...zone], {zoneType: 'demand', proximal: 93, distal: 88,
            legOutEndTime: f.bar(5).time});
        expect(freshness.oldestTimeNeeded(moved, P, trackers)).toBe(f.bar(5).time);
    });
});

// ---- The engine: a long replay, evicting and keeping every bar ----

async function replay({days, seed, params = {}, keepEveryBar = false}) {
    const s = syntheticReplay({seed: seed, replayDays: days});
    const connector = new HistoricalDataConnector({instrument: s.instrument,
        timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom, store: s.store});
    let engine = null;
    const maxHeld = {HTF: 0, ITF: 0, LTF: 0};
    const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    let result;
    try {
        result = await runBacktest({connector: connector, timeframes: s.timeframes,
            engineFactory: (c, {onDecision}) => {
                engine = new TradingLogic(c, false, {clock: c.clock, backtest: true, onDecision: onDecision,
                    params: Object.assign({instrument: c.instrument, timeframePreset: s.timeframes}, params)});
                engine.retainAllBars = keepEveryBar;
                return engine;
            },
            onBar: () => {
                for (const role of ['HTF', 'ITF', 'LTF']) {
                    maxHeld[role] = Math.max(maxHeld[role], engine.barMap.get(engine[role]).size);
                }
            }});
    } finally {
        spies.forEach((spy) => spy.mockRestore());
    }
    expect(connector.fatalError).toBeNull();
    return {result: result, engine: engine, maxHeld: maxHeld,
        requestsHash: hashJson(result.requests.map((r) => [r.time, r.method, r.args]))};
}

describe.each([
    ['the default rules', 4, {}, true],
    ['scoreMode seiden (confirmation entries)', 7, {scoreMode: 'seiden'}, true],
    ['entryMode confirmation, plan 2 and the technical trail', 4,
        {entryMode: 'confirmation', exitPlan: 'plan2', trailMode: 'technical'}, true],
    ['the structure trail and a time stop (V08a)', 4, {trailMode: 'structure', timeStopBars: 24}, true],
    // V03 counts a broken zone's visits from scratch, so its LTF keeps each zone's bars from the start of counting
    ['the zone-break variant (V03, break_retest)', 4, {zoneTradeMode: 'break_retest'}, false],
])('a 20-day replay under %s, evicting and keeping every bar', (label, seed, params, ltfBounded) => {
    let bounded;
    let reference;

    beforeAll(async () => {
        bounded = await replay({days: 20, seed: seed, params: params});
        reference = await replay({days: 20, seed: seed, params: params, keepEveryBar: true});
    }, 240000);

    test('the same ledger and the same order calls', () => {
        expect(bounded.result.ledger.length).toBeGreaterThan(1);
        expect(bounded.result.ledgerHash).toBe(reference.result.ledgerHash);
        expect(bounded.requestsHash).toBe(reference.requestsHash);
        expect(bounded.result.decisions).toEqual(reference.result.decisions);
    });

    test('bars were evicted many times, and each map stayed within its bound', () => {
        const e = bounded.engine;
        for (const role of ['HTF', 'ITF', 'LTF']) {
            const tf = e[role];
            // The reference holds every bar; the bounded map evicted most of them
            expect(reference.engine.barMap.get(tf).size - e.barMap.get(tf).size).toBeGreaterThan(20);
            expect(e.evictedThrough.get(tf)).toBeGreaterThan(e.firstEvicted.get(tf));
            // The bound: the loaded size, or the bars from the oldest time a reader needs, whichever is larger (one
            // more right after a new bar). It does not grow with the run: the largest map of the 20 days is a small
            // part of what the reference holds
            const floor = e.barMapFloor.get(tf);
            const held = e.getSortedBarTimes(tf);
            const needed = held.filter((t) => t >= e.getRetainedFromTime(tf)).length;
            expect(held.length).toBeLessThanOrEqual(Math.max(floor, needed) + 1);
            if (role !== 'LTF' || ltfBounded) {
                expect(bounded.maxHeld[role]).toBeLessThan(reference.engine.barMap.get(tf).size / 3);
            }
        }
    });
});

describe('the engine\'s retention rule', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    test('keeps every bar for the test-only reference, and under a legacy rule set the oldest zone\'s bars', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.retainAllBars = true;
        expect(tl.getRetainedFromTime(LTF)).toBe(-Infinity);
        expect(tl.usesBoundedBars()).toBe(false);
        const legacy = makeLogic({bars: {[LTF]: f.DBR}, price: 105,
            logic: {backtest: true, params: {exitRules: 'legacy'}}});
        expect(legacy.tl.getRetainedFromTime(LTF)).toBe(Infinity);
        legacy.tl.assessTimeFrame(LTF);
        expect(legacy.tl.getRetainedFromTime(LTF)).toBe(f.DBR[0].time);
    });

    test('keeps every bar until a first zone gives the scan a cut, and an empty map has nothing to drop', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        expect(tl.getRetainedFromTime(LTF)).toBe(-Infinity);
        expect(tl.removeFirstBarFromMap(LTF)).toBe(false);
        tl.barMap.set(LTF, new Map());
        expect(tl.getRetainedFromTime(LTF)).toBe(Infinity);
        expect(tl.getSortedBarTimes(99)).toEqual([]);
    });

    test('a timeframe with no zone map keeps no bars for zones; the other readers still bound the map', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        expect(tl.retainedForZones(LTF, undefined)).toBe(Infinity);
        tl.baseMap.delete(LTF);
        const from = tl.getRetainedFromTime(LTF);
        expect(Number.isFinite(from)).toBe(true);
        expect(from).toBeLessThanOrEqual(f.DBR[f.DBR.length - 1].time);
    });

    test('under the zone-break variant (V03) the LTF keeps each zone\'s bars from the start of counting', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105,
            logic: {backtest: true, params: {zoneTradeMode: 'break_retest'}}});
        tl.assessTimeFrame(LTF);
        const held = Array.from(tl.baseMap.get(LTF).values());
        expect(held.length).toBeGreaterThan(0);
        // freshBeforeBreak counts a broken zone's visits from scratch, from the start of counting on
        const needed = Math.min(...held.map((zone) => freshness.countingStart(zone).after));
        expect(tl.retainedForBreaks(LTF, tl.baseMap.get(LTF))).toBe(needed);
        expect(tl.getRetainedFromTime(LTF)).toBeLessThanOrEqual(needed);
        // The other timeframes, the reversal rules and a timeframe with no zone map need nothing for it
        expect(tl.retainedForBreaks(ITF, tl.baseMap.get(LTF))).toBe(Infinity);
        expect(tl.retainedForBreaks(LTF, undefined)).toBe(Infinity);
        const reversal = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        reversal.tl.assessTimeFrame(LTF);
        expect(reversal.tl.retainedForBreaks(LTF, reversal.tl.baseMap.get(LTF))).toBe(Infinity);
    });

    test('the bounded zone update records the zones it removed, which the zone-break variant reads', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        expect(tl.usesBoundedBars()).toBe(true);
        tl.assessTimeFrame(LTF);
        expect(Array.isArray(tl.lastInvalidated.get(LTF))).toBe(true);
    });

    test('the ITF keeps every bar until the trend has been named once', () => {
        const {tl} = makeLogic({bars: {[ITF]: f.DBR}, price: 105});
        tl.assessTimeFrame(ITF);
        expect(tl.getRetainedFromTime(ITF)).toBe(-Infinity);
        tl.determineTrend();
        expect(tl.trendRetainFrom).toBe(f.DBR[0].time);
    });

    test('a removed zone that is valid again keeps the bars from its base on', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        const registry = tl.zoneRegistries.get(LTF);
        const key = registry.keys[0];
        const zone = registry.get(key).zone;
        registry.settle(key, {time: f.DBR[5].time, close: 1, reason: 'x'}, f.DBR);
        expect(registry.pending.has(key)).toBe(true);
        // The invalidating bar changed: no hit any more, so the zone is valid again but not in the map
        registry.recheckPending(f.DBR, P);
        expect(registry.get(key).invalidation).toBeNull();
        expect(tl.getRetainedFromTime(LTF)).toBeLessThanOrEqual(zone[zone.length - 1].time);
    });

    test('an open position keeps the LTF bars since its fill', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        const before = tl.getRetainedFromTime(LTF);
        tl.tradeManager._filledAt.set('uid', f.T0 - f.MINUTE);
        expect(tl.getRetainedFromTime(LTF)).toBe(f.T0 - f.MINUTE);
        tl.tradeManager._filledAt.set('uid', NaN);
        expect(tl.getRetainedFromTime(LTF)).toBe(before);
    });

    test('a confirmation needs the bars after the zone\'s base: refused once they were evicted', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105,
            logic: {params: {entryMode: 'confirmation'}}});
        tl.assessTimeFrame(LTF);
        const zone = tl.getBasesTimeFrame(LTF)[0];
        // The tracker kept by the zone update answers
        expect(tl.confirmEntry(zone, LTF, [], 'buy', zone.proximal, zone.distal)).toBeNull();
        expect(tl.getExitMarket(zone, LTF).confirmEntry('buy', zone.proximal, zone.distal)).toBeNull();
        // Asked for other lines, it would need every bar after the base again
        tl.evictedThrough.set(LTF, zone[zone.length - 1].time + 1);
        expect(() => tl.confirmEntry(zone, LTF, [], 'buy', zone.proximal + 1, zone.distal))
            .toThrow(/needs bars that were evicted/);
    });

    test('with no zone left, a structure boundary lets the map shrink back to its loaded size', () => {
        const clock = {t: f.NOW, now() { return this.t; }};
        // The DBR zone, then flat bars far below its distal line: the zone is invalidated and none forms again
        const {tl, connector} = makeLogic({bars: {[LTF]: f.DBR}, price: 110, logic: {clock: clock}});
        tl.barMapFloor.set(LTF, 6);
        tl.assessTimeFrame(LTF);
        const flat = (i) => ({status: 'ok', tick: f.T0 + i * f.MINUTE, open: 50, high: 51, low: 49, close: 50.2});
        const step = (i) => ({status: 'ok', tick: f.T0 + i * f.MINUTE, open: 50, high: 61, low: 49, close: 60});
        const sizes = [];
        for (let i = 6; i < 60; i++) {
            const data = i % 5 === 0 ? step(i) : flat(i);
            connector.setPrice(INSTRUMENT, data.close);
            tl.addSubscribedBarToMap(LTF, data);
            tl.assessTimeFrame(LTF);
            sizes.push(tl.barMap.get(LTF).size);
        }
        expect(tl.getBasesTimeFrame(LTF)).toEqual([]);
        expect(tl.scanCuts.get(LTF)).toBeGreaterThan(f.DBR[5].time);
        expect(sizes[sizes.length - 1]).toBeLessThan(Math.max(...sizes));
    });
});
